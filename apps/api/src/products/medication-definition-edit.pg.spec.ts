/**
 * Previewing the exact-match definition, relinking a product to another definition
 * in one call (PUT), and "500mg" = "500 mg" when a definition is found or created.
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { ProductMedicationLinkService } from './product-medication-link';

let prisma: PrismaService;
let stop: () => Promise<void>;
let service: ProductMedicationLinkService;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
  service = new ProductMedicationLinkService(prisma);
}, 120_000);
afterAll(() => stop?.());

const unique = () => `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const newProduct = (data: object = {}) => prisma.product.create({ data: { name: `Producto-${unique()}`, ...data } });
const failure = (p: Promise<unknown>) =>
  p.then(
    () => 'done',
    (e: any) => [e.getStatus?.(), e.getResponse?.().code, e.getResponse?.().field, e.getResponse?.().definitionId],
  );
const def = (ingredient: string, strength = '500 mg', form: any = 'TABLET') => ({
  definition: { form, route: 'ORAL' as const, strength, ingredients: [{ name: ingredient, concentrationValue: 500, concentrationUnit: 'mg' }] },
});

describe('findOrCreateMedicationDefinition strength spacing', () => {
  test('"500mg" and "500 mg" are one definition', async () => {
    const name = `Paracetamol-${unique()}`;
    const a = await service.link((await newProduct()).id, def(name, '500 mg'));
    const b = await service.link((await newProduct()).id, def(name, '500mg'));

    assert({
      given: 'the same medicine sent once with a space and once without',
      should: 'share one definition',
      actual: a.definitionId === b.definitionId,
      expected: true,
    });
  });
});

describe('ProductMedicationLinkService.matchDefinition', () => {
  test('finds the exact definition ("500mg" = "500 mg") with how many products use it, and creates nothing', async () => {
    const name = `Metformina-${unique()}`;
    const { definitionId } = await service.link((await newProduct()).id, def(name, '500 mg'));
    await service.link((await newProduct()).id, { definitionId });

    const hit = await service.matchDefinition(def(name, '500mg').definition);

    assert({
      given: 'a definition used by two products and the same medicine typed without a space',
      should: 'return it with productCount 2',
      actual: [hit.definition?.id, hit.definition?.productCount],
      expected: [definitionId, 2],
    });
  });

  test('a different strength, or an ingredient that does not exist yet, is no match and creates nothing', async () => {
    const name = `Glibenclamida-${unique()}`;
    await service.link((await newProduct()).id, def(name, '5 mg'));
    const before = await prisma.activeIngredient.count();

    const otherStrength = await service.matchDefinition(def(name, '10 mg').definition);
    const newIngredient = await service.matchDefinition(def(`Nuevo-${unique()}`).definition);

    assert({
      given: 'another strength, and an ingredient name nobody has',
      should: 'answer null for both and add no ingredient',
      actual: [otherStrength.definition, newIngredient.definition, await prisma.activeIngredient.count()],
      expected: [null, null, before],
    });
  });
});

describe('ProductMedicationLinkService.relink', () => {
  test('moves a linked product to another definition in one call, keeping receta and controlado', async () => {
    const product = await newProduct();
    const from = await service.link(product.id, def(`A-${unique()}`));
    await prisma.product.update({ where: { id: product.id }, data: { requiresPrescription: true, isControlled: true } });
    const to = await service.link((await newProduct()).id, def(`B-${unique()}`));

    await service.relink(product.id, { definitionId: to.definitionId });
    const saved = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });

    assert({
      given: 'a linked, receta+controlado product relinked to another existing definition',
      should: 'point at the new one and keep both flags',
      actual: [saved.medicationDefinitionId === to.definitionId, saved.medicationDefinitionId === from.definitionId, saved.requiresPrescription, saved.isControlled],
      expected: [true, false, true, true],
    });
  });

  test('an unlinked product is refused', async () => {
    const other = await service.link((await newProduct()).id, def(`C-${unique()}`));
    assert({
      given: 'a product that is not a medication',
      should: 'answer 400 NOT_A_MEDICATION',
      actual: await failure(service.relink((await newProduct()).id, { definitionId: other.definitionId })),
      expected: [400, 'NOT_A_MEDICATION', undefined, undefined],
    });
  });
});
