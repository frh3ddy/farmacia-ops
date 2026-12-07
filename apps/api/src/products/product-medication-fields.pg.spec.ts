/**
 * A medication's product-level fields (presentación, receta, controlado) via
 * updateProduct (#21 slice 6b), against a real Postgres engine. The shared
 * MedicationDefinition is never touched.
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { ProductsService } from './products.service';

let prisma: PrismaService;
let stop: () => Promise<void>;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
}, 120_000);

afterAll(() => stop?.());

const unique = () => `${Date.now()}${Math.floor(Math.random() * 1e6)}`;

async function medication(data: object = {}) {
  const ingredient = await prisma.activeIngredient.create({ data: { name: `Paracetamol-${unique()}` } });
  const definition = await prisma.medicationDefinition.create({
    data: {
      name: 'Paracetamol 500 mg tablet',
      form: 'TABLET',
      route: 'ORAL',
      strength: '500 mg',
      ingredients: { create: { activeIngredientId: ingredient.id, concentrationValue: 500, concentrationUnit: 'mg' } },
    },
  });
  const product = await prisma.product.create({
    data: { name: `Med-${unique()}`, medicationDefinitionId: definition.id, quantity: 20, presentation: 'Caja c/20 tabletas', ...data },
  });
  return { product, definition };
}

const service = () => new ProductsService(prisma);
const reload = (id: string) => prisma.product.findUniqueOrThrow({ where: { id } });
const failure = (p: Promise<unknown>) =>
  p.then(
    () => 'done',
    (e: any) => [e.getStatus?.(), e.getResponse?.().code ?? e.getResponse?.().message],
  );

describe('ProductsService.updateProduct — medication fields (Postgres)', () => {
  test('presentation, receta and controlado on a medication', async () => {
    const { product, definition } = await medication();

    await service().updateProduct(product.id, { presentation: 'Caja c/10 tabletas', requiresPrescription: true, isControlled: true });
    const saved = await reload(product.id);
    const sharedAfter = await prisma.medicationDefinition.findUniqueOrThrow({ where: { id: definition.id } });

    assert({
      given: 'a medication edited with a presentation, receta and controlado',
      should: 'store them as this product’s own values and leave the shared definition alone',
      actual: [saved.presentation, saved.manualPresentation, saved.requiresPrescription, saved.isControlled, sharedAfter.strength],
      expected: ['Caja c/10 tabletas', 'Caja c/10 tabletas', true, true, '500 mg'],
    });
  });

  test("'' clears the manual presentation and brings the derived one back", async () => {
    const { product } = await medication({ manualPresentation: 'Mi presentación', presentation: 'Mi presentación' });

    await service().updateProduct(product.id, { presentation: '' });
    const saved = await reload(product.id);

    assert({
      given: "presentation '' on a medication with a manual presentation",
      should: 'drop the override and show the derived presentación',
      actual: [saved.manualPresentation, saved.presentation],
      expected: [null, 'Tableta 500mg'],
    });
  });

  test('a product that is not a medication refuses all three', async () => {
    const plain = await prisma.product.create({ data: { name: `Gasa-${unique()}` } });
    const results = [];
    for (const body of [{ presentation: 'x' }, { requiresPrescription: true }, { isControlled: true }]) {
      results.push(await failure(service().updateProduct(plain.id, body)));
    }

    assert({
      given: 'presentation, receta or controlado sent for a product with no medication',
      should: '400 NOT_A_MEDICATION each time, nothing saved',
      actual: [results, (await reload(plain.id)).requiresPrescription],
      expected: [Array(3).fill([400, 'NOT_A_MEDICATION']), false],
    });
  });

  test('wrong types are refused on a real medication, and nothing is saved', async () => {
    const { product } = await medication();
    const results = [];
    for (const body of [{ requiresPrescription: 'yes' }, { isControlled: 1 }, { presentation: 5 }]) {
      results.push(await failure(service().updateProduct(product.id, body as any)));
    }
    const saved = await reload(product.id);

    assert({
      given: 'a string for receta, a number for controlado and a number for presentation, on a medication',
      should: 'answer 400 with the field message each time and keep the stored values',
      actual: [results, saved.requiresPrescription, saved.isControlled, saved.presentation],
      expected: [
        [
          [400, '"Requiere receta" debe ser sí o no'],
          [400, '"Sustancia controlada" debe ser sí o no'],
          [400, 'La presentación debe ser texto'],
        ],
        false,
        false,
        'Caja c/20 tabletas',
      ],
    });
  });

  test('the generated name and a presentation sent together leave each other alone', async () => {
    const { product } = await medication({ manualName: 'Nombre a mano', name: 'Nombre a mano' });

    await service().updateProduct(product.id, { useGeneratedName: true, presentation: 'Caja c/10 tabletas' });
    const saved = await reload(product.id);

    assert({
      given: 'useGeneratedName together with a presentation',
      should: 'drop the manual name only, and keep the new manual presentation',
      actual: [saved.manualName, saved.manualPresentation, saved.presentation],
      expected: [null, 'Caja c/10 tabletas', 'Caja c/10 tabletas'],
    });
  });
});
